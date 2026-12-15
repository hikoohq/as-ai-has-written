import { useEffect } from "react";

const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "submit",
  "reset",
  "checkbox",
  "radio",
  "file",
  "image",
  "hidden",
  "range",
  "color",
]);

const INTERACTIVE_CLICK_SELECTOR = [
  "button",
  "a[href]",
  "input",
  "textarea",
  "select",
  "summary",
  "label",
  "[contenteditable='']",
  "[contenteditable='true']",
  "[role='button']",
  "[role='menuitem']",
  "[role='option']",
  "[role='tab']",
  "[role='checkbox']",
  "[role='radio']",
  "[role='switch']",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

function isRestorableEditable(el: Element | null): el is HTMLElement {
  if (!(el instanceof HTMLElement) || !el.isConnected || el.hidden) return false;
  if (el.getClientRects().length === 0 || el.closest("[inert], [aria-hidden='true']")) return false;
  if (el instanceof HTMLTextAreaElement) return !el.disabled && !el.readOnly;
  if (el instanceof HTMLInputElement) {
    return !el.disabled && !el.readOnly && !NON_TEXT_INPUT_TYPES.has(el.type.toLowerCase());
  }
  return el.isContentEditable && el.getAttribute("aria-disabled") !== "true";
}

function isBlockedByHigherModal(el: HTMLElement): boolean {
  for (const modal of document.querySelectorAll<HTMLElement>("[aria-modal='true']")) {
    if (modal.hidden || modal.closest("[inert], [aria-hidden='true']") || modal.getClientRects().length === 0) continue;
    if (!modal.contains(el)) return true;
  }
  return false;
}

/**
 * Restores focus to the previously focused editable control (`{ preventScroll: true }`)
 * when the window/webview regains focus without clicking an interactive control.
 */
export function useRestoreInputFocus(): void {
  useEffect(() => {
    let saved: HTMLElement | null = null;
    let rafId: number | null = null;

    const cancelPending = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
    };

    const onBlur = () => {
      cancelPending();
      const active = document.activeElement;
      saved = isRestorableEditable(active) ? active : null;
    };

    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target?.closest(INTERACTIVE_CLICK_SELECTOR)) {
        saved = null;
        cancelPending();
      }
    };

    const onFocus = () => {
      const target = saved;
      if (!target) return;
      cancelPending();
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        if (saved !== target) return;
        saved = null;
        const active = document.activeElement;
        if (active && active !== document.body && active !== document.documentElement && active !== target) return;
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed && !target.contains(sel.anchorNode)) return;
        if (!isRestorableEditable(target) || isBlockedByHigherModal(target)) return;
        target.focus({ preventScroll: true });
      });
    };

    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      cancelPending();
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, []);
}
