import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { dialogStack } from "@hikoo-core/ai-weaver-ui/react";

const NESTED_LAYER_SELECTOR =
  '.paper-popover, .sp-menu-list, .sp-confirm-backdrop, .sp-confirm, [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';

const OPEN_NESTED_OVERLAY_SELECTOR =
  ".paper-popover, .sp-menu-list, .sp-confirm-backdrop";

const FOCUSABLE_SELECTOR =
  'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

export interface UseFloatingPanelOptions {
  open: boolean;
  onClose: (restoreFocus: boolean) => void;
  align?: "start" | "end";
  offset?: number;
  /** Lock popover width to anchor width (clamped to viewport). */
  matchExactWidth?: boolean;
  /** Center as a wide floating sheet (e.g. ProgressBar zoomed overview). */
  centered?: boolean;
  /** Pause outside-click and Escape handling while a nested menu/dialog is active. */
  suspended?: boolean;
  /** One-shot ref set true on keyboard trigger open so focus moves into panel content. */
  focusOnOpenRef?: { current: boolean };
}

/**
 * Anchored floating panel positioned in `document.body` (`z-index: 2050`) that
 * tracks anchor resizes via ResizeObserver, preserves nested Portal layers
 * (`Select`, menus, `ConfirmDialog` at 2090/2100), and guards IME Escape.
 */
export function useFloatingPanel<A extends HTMLElement, P extends HTMLElement>({
  open,
  onClose,
  align = "start",
  offset = 6,
  matchExactWidth = false,
  centered = false,
  suspended = false,
  focusOnOpenRef,
}: UseFloatingPanelOptions) {
  const anchorRef = useRef<A | null>(null);
  const popoverRef = useRef<P | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const suspendedRef = useRef(suspended);
  suspendedRef.current = suspended;

  const place = useCallback(() => {
    const pop = popoverRef.current;
    if (!pop) return;
    const viewW = document.documentElement.clientWidth;
    const viewH = window.innerHeight;
    const inBody = pop.parentElement === document.body;

    if (centered) {
      const pad = 16;
      const targetW = Math.min(920, Math.max(280, viewW - pad * 2));
      const targetMaxH = Math.min(680, Math.max(220, Math.floor(viewH * 0.78)));
      pop.style.width = `${targetW}px`;
      pop.style.maxWidth = `${targetW}px`;
      pop.style.minWidth = "";
      pop.style.maxHeight = `${targetMaxH}px`;
      let originLeft = 0;
      let originTop = 0;
      let width = pop.offsetWidth;
      let height = pop.offsetHeight;
      if (!inBody) {
        pop.style.left = "0px";
        pop.style.top = "0px";
        const origin = pop.getBoundingClientRect();
        originLeft = origin.left;
        originTop = origin.top;
        width = origin.width;
        height = origin.height;
      }
      const left = Math.max(pad, Math.round((viewW - width) / 2));
      const top = Math.max(pad, Math.round((viewH - height) / 2));
      pop.style.left = `${Math.round(left - originLeft)}px`;
      pop.style.top = `${Math.round(top - originTop)}px`;
      pop.style.transformOrigin = "center center";
      pop.dataset.placement = "center";
      pop.dataset.placed = "true";
      return;
    }

    const anchor = anchorRef.current;
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    const pad = 8;
    const maxW = Math.max(200, viewW - pad * 2);

    if (matchExactWidth) {
      const w = Math.min(Math.max(240, Math.round(rect.width)), maxW);
      pop.style.width = `${w}px`;
      pop.style.maxWidth = `${w}px`;
      pop.style.minWidth = "";
    } else {
      pop.style.width = "";
      pop.style.maxWidth = `${maxW}px`;
      pop.style.minWidth = `${Math.min(Math.round(rect.width), maxW)}px`;
    }
    pop.style.maxHeight = "";

    let originLeft = 0;
    let originTop = 0;
    let naturalH = pop.offsetHeight;
    if (!inBody) {
      pop.style.left = "0px";
      pop.style.top = "0px";
      const origin = pop.getBoundingClientRect();
      originLeft = origin.left;
      originTop = origin.top;
      naturalH = origin.height;
    }

    const spaceBelow = viewH - rect.bottom - offset - pad;
    const spaceAbove = rect.top - offset - pad;
    const openAbove = naturalH > spaceBelow && spaceAbove > spaceBelow;
    const availH = openAbove ? spaceAbove : spaceBelow;
    const cappedMaxH = Math.max(140, Math.floor(Math.min(availH, viewH * 0.68)));
    pop.style.maxHeight = `${cappedMaxH}px`;

    const width = inBody ? pop.offsetWidth : pop.getBoundingClientRect().width;
    const height = inBody ? pop.offsetHeight : pop.getBoundingClientRect().height;
    let left = align === "end" ? rect.right - width : rect.left;
    left = Math.min(Math.max(pad, left), Math.max(pad, viewW - width - pad));
    let top = openAbove ? rect.top - height - offset : rect.bottom + offset;
    top = Math.min(Math.max(pad, top), Math.max(pad, viewH - height - pad));

    pop.style.left = `${Math.round(left - originLeft)}px`;
    pop.style.top = `${Math.round(top - originTop)}px`;
    pop.style.transformOrigin = `${align === "end" ? "right" : "left"} ${openAbove ? "bottom" : "top"}`;
    pop.dataset.placement = openAbove ? "top" : "bottom";
    pop.dataset.placed = "true";
  }, [align, offset, matchExactWidth, centered]);

  useLayoutEffect(() => {
    if (open) place();
  }, [open, centered, place]);

  useEffect(() => {
    if (!open) return;
    return dialogStack.registerOverlay();
  }, [open]);

  useEffect(() => {
    if (!open || !focusOnOpenRef?.current) return;
    focusOnOpenRef.current = false;
    const raf = window.requestAnimationFrame(() => {
      const pop = popoverRef.current;
      if (!pop) return;
      const scope = pop.querySelector<HTMLElement>("[data-floating-focus]") ?? pop;
      const target =
        scope.querySelector<HTMLElement>(FOCUSABLE_SELECTOR) ??
        pop.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
      target?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [open, focusOnOpenRef]);

  useEffect(() => {
    if (!open) return;

    let ro: ResizeObserver | null = null;
    let popRaf = 0;
    let lastPopW: number | null = null;
    let lastPopH: number | null = null;
    const anchor = anchorRef.current;
    const pop = popoverRef.current;
    if (typeof ResizeObserver !== "undefined" && (anchor || pop)) {
      ro = new ResizeObserver((entries) => {
        let anchorResized = false;
        let popResized = false;
        for (const entry of entries) {
          if (entry.target === anchor) {
            anchorResized = true;
          } else if (entry.target === pop) {
            const w = Math.round(entry.borderBoxSize?.[0]?.inlineSize ?? entry.contentRect.width);
            const h = Math.round(entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height);
            if (lastPopW === null || lastPopH === null) {
              lastPopW = w;
              lastPopH = h;
            } else if (Math.abs(w - lastPopW) >= 1 || Math.abs(h - lastPopH) >= 1) {
              lastPopW = w;
              lastPopH = h;
              popResized = true;
            }
          }
        }
        if ((anchorResized || popResized) && !popRaf) {
          popRaf = window.requestAnimationFrame(() => {
            popRaf = 0;
            place();
          });
        }
      });
      if (anchor) ro.observe(anchor);
      if (pop) ro.observe(pop);
    }

    const onPointerDown = (event: PointerEvent) => {
      if (suspendedRef.current) return;
      const target = event.target;
      if (
        target instanceof Node &&
        (anchorRef.current?.contains(target) || popoverRef.current?.contains(target))
      ) {
        return;
      }
      if (
        target instanceof Element &&
        (target.closest(NESTED_LAYER_SELECTOR) || target.closest(".written-sidebar-resizer"))
      ) {
        return;
      }
      const openNested = document.querySelector(OPEN_NESTED_OVERLAY_SELECTOR);
      if (openNested && openNested !== popoverRef.current) {
        return;
      }
      onCloseRef.current(false);
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (suspendedRef.current) return;
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      onCloseRef.current(true);
    };

    const onScroll = (event: Event) => {
      if (!(event.target instanceof Node && popoverRef.current?.contains(event.target))) {
        place();
      }
    };

    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", place);
    return () => {
      if (popRaf) window.cancelAnimationFrame(popRaf);
      ro?.disconnect();
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", place);
    };
  }, [open, place]);

  return { anchorRef, popoverRef, place };
}
