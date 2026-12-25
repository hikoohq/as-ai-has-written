export type QuickSwitchModifier = "meta" | "alt" | "ctrl" | null;
export type QuickSwitchShortcutPref = "default" | "alt" | "ctrl" | "off";

export const QUICK_SWITCH_BADGE_DELAY_MS = 150;

export function resolveLocalQuickSwitchModifier(
  pref: QuickSwitchShortcutPref | string | undefined,
  isMac: boolean,
): QuickSwitchModifier {
  if (pref === "off") return null;
  if (pref === "alt") return "alt";
  if (pref === "ctrl") return "ctrl";
  return isMac ? "meta" : "ctrl";
}

export function formatQuickSwitchBadge(
  modifier: QuickSwitchModifier,
  isMac: boolean,
  index: number,
): string | null {
  if (!modifier || !Number.isInteger(index) || index < 1 || index > 9) return null;
  if (isMac) {
    const glyph = modifier === "meta" ? "⌘" : modifier === "alt" ? "⌥" : "⌃";
    return `${glyph}${index}`;
  }
  const label = modifier === "alt" ? "Alt " : "Ctrl ";
  return `${label}${index}`;
}

export interface QuickSwitchKeyEventLike {
  code?: string;
  key?: string;
  keyCode?: number;
  isComposing?: boolean;
  repeat?: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}

export function hasBlockingModalOpen(root: ParentNode | null | undefined = typeof document !== "undefined" ? document : null): boolean {
  if (!root || typeof root.querySelector !== "function") return false;
  return Boolean(root.querySelector('[aria-modal="true"], dialog[open]'));
}

export function hasExactQuickSwitchModifier(
  event: Pick<QuickSwitchKeyEventLike, "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
  modifier: QuickSwitchModifier,
): boolean {
  if (!modifier) return false;
  if (modifier === "meta") {
    return Boolean(event.metaKey) && !event.ctrlKey && !event.altKey && !event.shiftKey;
  }
  if (modifier === "alt") {
    return Boolean(event.altKey) && !event.metaKey && !event.ctrlKey && !event.shiftKey;
  }
  return Boolean(event.ctrlKey) && !event.metaKey && !event.altKey && !event.shiftKey;
}

/**
 * Matches physical `Digit1`..`Digit9` with the exact configured single modifier.
 * Strictly ignores IME composition, key repeats, extraneous modifiers, and `"off"`.
 */
export function matchQuickSwitchKeydown(
  event: QuickSwitchKeyEventLike,
  modifier: QuickSwitchModifier,
): number | null {
  if (!modifier) return null;
  if (event.isComposing || event.keyCode === 229 || event.repeat) return null;
  if (!hasExactQuickSwitchModifier(event, modifier)) return null;
  const code = typeof event.code === "string" ? event.code : "";
  const matched = /^Digit([1-9])$/.exec(code);
  if (!matched) return null;
  return Number(matched[1]);
}

export function isPureQuickSwitchModifierDown(
  event: QuickSwitchKeyEventLike,
  modifier: QuickSwitchModifier,
): boolean {
  if (!modifier) return false;
  if (event.isComposing || event.keyCode === 229) return false;
  const targetKey = modifier === "meta" ? "Meta" : modifier === "alt" ? "Alt" : "Control";
  if (event.key !== targetKey) return false;
  return hasExactQuickSwitchModifier(event, modifier);
}

export function isQuickSwitchModifierReleased(
  event: QuickSwitchKeyEventLike,
  modifier: QuickSwitchModifier,
): boolean {
  if (!modifier) return true;
  const targetKey = modifier === "meta" ? "Meta" : modifier === "alt" ? "Alt" : "Control";
  if (event.key === targetKey) return true;
  if (modifier === "meta") return !event.metaKey;
  if (modifier === "alt") return !event.altKey;
  return !event.ctrlKey;
}
