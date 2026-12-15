import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { dialogStack, PopoverPortal } from "@hikoo-core/ai-weaver-ui/react";
import { Icon } from "./types.js";
import {
  copyPlainText,
  MAX_QUOTE_ANCHOR,
  MAX_QUOTE_EXCERPT,
  type DraftQuoteItem,
} from "./quote-helpers.js";

export interface ResolvedSelectionMessage {
  seq?: number;
  author: string;
  sourceFrom?: string;
}

export interface SelectionQuoteBarProps {
  containerRef: RefObject<HTMLElement | null>;
  disabled?: boolean;
  resolveMessage: (messageId: string) => ResolvedSelectionMessage | null;
  onQuote: (quote: Omit<DraftQuoteItem, "localId">) => void;
  onStatus?: (text: string, error?: boolean) => void;
}

interface ActiveSelection {
  messageId: string;
  seq?: number;
  author: string;
  sourceFrom?: string;
  rawText: string;
  excerpt: string;
  prefix: string;
  suffix: string;
  rect: { left: number; top: number; right: number; bottom: number; width: number };
}

function closestElement(node: Node | null): Element | null {
  if (!node) return null;
  return node instanceof Element ? node : node.parentElement;
}

function extractSelectionAnchors(range: Range, textRoot: Element): { prefix: string; suffix: string } {
  try {
    const pre = document.createRange();
    pre.selectNodeContents(textRoot);
    pre.setEnd(range.startContainer, range.startOffset);
    const before = pre.toString();

    const post = document.createRange();
    post.selectNodeContents(textRoot);
    post.setStart(range.endContainer, range.endOffset);
    const after = post.toString();

    return {
      prefix: before.slice(-MAX_QUOTE_ANCHOR),
      suffix: after.slice(0, MAX_QUOTE_ANCHOR),
    };
  } catch {
    return { prefix: "", suffix: "" };
  }
}

export function SelectionQuoteBar({
  containerRef,
  disabled = false,
  resolveMessage,
  onQuote,
  onStatus,
}: SelectionQuoteBarProps) {
  const [selection, setSelection] = useState<ActiveSelection | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  const resolveRef = useRef(resolveMessage);
  resolveRef.current = resolveMessage;

  const inspectSelection = useCallback(() => {
    if (disabled) {
      setSelection(null);
      return;
    }
    const container = containerRef.current;
    const sel = window.getSelection();
    if (!container || !sel || sel.rangeCount === 0 || sel.isCollapsed) {
      setSelection(null);
      return;
    }
    const raw = sel.toString();
    const excerpt = Array.from(raw.trim()).slice(0, MAX_QUOTE_EXCERPT).join("");
    if (!excerpt) {
      setSelection(null);
      return;
    }
    const range = sel.getRangeAt(0);
    const startEl = closestElement(range.startContainer);
    const endEl = closestElement(range.endContainer);
    if (!startEl || !endEl) {
      setSelection(null);
      return;
    }
    if (
      !container.contains(startEl) ||
      !container.contains(endEl) ||
      startEl.closest("input, textarea, [contenteditable='true'], .spt-quote-list, .spt-actions") ||
      endEl.closest("input, textarea, [contenteditable='true'], .spt-quote-list, .spt-actions")
    ) {
      setSelection(null);
      return;
    }
    const startMsg = startEl.closest<HTMLElement>("[data-msg-id]");
    const endMsg = endEl.closest<HTMLElement>("[data-msg-id]");
    if (!startMsg || !endMsg || startMsg !== endMsg) {
      setSelection(null);
      return;
    }
    const startText = startEl.closest(".spt-text");
    const endText = endEl.closest(".spt-text");
    if (!startText || !endText) {
      setSelection(null);
      return;
    }
    const messageId = startMsg.dataset.msgId;
    if (!messageId) {
      setSelection(null);
      return;
    }
    const meta = resolveRef.current(messageId);
    if (!meta) {
      setSelection(null);
      return;
    }
    const rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      setSelection(null);
      return;
    }
    const containerRect = container.getBoundingClientRect();
    if (rect.bottom < containerRect.top || rect.top > containerRect.bottom) {
      setSelection(null);
      return;
    }
    const anchorRoot = startText === endText ? startText : startMsg;
    const { prefix, suffix } = extractSelectionAnchors(range, anchorRoot);
    setSelection({
      messageId,
      seq: meta.seq,
      author: meta.author,
      sourceFrom: meta.sourceFrom,
      rawText: raw,
      excerpt,
      prefix,
      suffix,
      rect: {
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        width: rect.width,
      },
    });
  }, [containerRef, disabled]);

  useEffect(() => {
    let raf = 0;
    const scheduleInspect = () => {
      if (raf) window.cancelAnimationFrame(raf);
      raf = window.requestAnimationFrame(() => {
        raf = 0;
        inspectSelection();
      });
    };
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && barRef.current?.contains(event.target)) return;
      setSelection(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        setSelection(null);
      }
    };
    const onScroll = () => setSelection(null);

    document.addEventListener("selectionchange", scheduleInspect);
    document.addEventListener("mouseup", scheduleInspect);
    document.addEventListener("keyup", scheduleInspect);
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    const scroller = containerRef.current;
    scroller?.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    return () => {
      if (raf) window.cancelAnimationFrame(raf);
      document.removeEventListener("selectionchange", scheduleInspect);
      document.removeEventListener("mouseup", scheduleInspect);
      document.removeEventListener("keyup", scheduleInspect);
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
      scroller?.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
    };
  }, [containerRef, inspectSelection]);

  useLayoutEffect(() => {
    const bar = barRef.current;
    if (!selection || !bar) return;
    const viewW = document.documentElement.clientWidth;
    const viewH = window.innerHeight;
    const pad = 8;
    const gap = 8;
    const w = bar.offsetWidth;
    const h = bar.offsetHeight;
    const centerX = selection.rect.left + selection.rect.width / 2;
    const left = Math.min(Math.max(pad, Math.round(centerX - w / 2)), Math.max(pad, viewW - w - pad));
    const openBelow = selection.rect.top - h - gap < pad && selection.rect.bottom + h + gap <= viewH - pad;
    const top = openBelow
      ? Math.min(viewH - h - pad, Math.round(selection.rect.bottom + gap))
      : Math.max(pad, Math.round(selection.rect.top - h - gap));
    bar.style.left = `${left}px`;
    bar.style.top = `${top}px`;
    bar.dataset.placement = openBelow ? "bottom" : "top";
    bar.dataset.placed = "true";
  }, [selection]);

  const hasSelection = Boolean(selection);
  useEffect(() => {
    if (!hasSelection) return;
    return dialogStack.registerOverlay();
  }, [hasSelection]);

  if (!selection) return null;

  const handleQuote = () => {
    const current = selection;
    window.getSelection()?.removeAllRanges();
    setSelection(null);
    onQuote({
      messageId: current.messageId,
      seq: current.seq,
      author: current.author,
      sourceFrom: current.sourceFrom,
      excerpt: current.excerpt,
      prefix: current.prefix || undefined,
      suffix: current.suffix || undefined,
    });
  };

  const handleCopy = () => {
    const text = selection.rawText;
    window.getSelection()?.removeAllRanges();
    setSelection(null);
    void copyPlainText(text).then((ok) => {
      onStatus?.(ok ? "已复制选中片段。" : "复制失败，请手动复制。", !ok);
    });
  };

  return (
    <PopoverPortal>
      <div
        ref={barRef}
        className="written-sel-bar"
        role="toolbar"
        aria-label="划词引用操作"
        onPointerDown={(e) => e.preventDefault()}
      >
        <button type="button" className="written-sel-btn is-primary" onClick={handleQuote}>
          <Icon name="quote" />
          <span>引用批注</span>
        </button>
        <span className="written-sel-sep" aria-hidden="true" />
        <button type="button" className="written-sel-btn" onClick={handleCopy}>
          <Icon name="copy" />
          <span>复制</span>
        </button>
      </div>
    </PopoverPortal>
  );
}
