import {
  hasIdentityNamePlaceholder,
  memberDisplayName,
  type GroupMember,
  type IdentityOption,
} from "./types.js";

export const TOUCH_BOTTOM_PX = 24;
export const NEAR_BOTTOM_PX = 80;

/**
 * Resolves a member label for the @ picker, guaranteeing `{identity}` placeholders never leak verbatim.
 */
export function resolveMentionMemberLabel(
  member: Pick<GroupMember, "id" | "name" | "overrideName" | "identity" | "harness">,
  identities?: readonly IdentityOption[],
): string {
  const resolved = memberDisplayName(member, identities);
  if (!hasIdentityNamePlaceholder(resolved)) return resolved;
  return resolved.replace(/\{identity\}/g, "").replace(/\s+/g, " ").trim() || member.id;
}

/**
 * Pure check deciding whether the scroll viewport has reached the bottom so the
 * scroll-to-bottom button must hide immediately (even with sub-pixel rounding or
 * inertial wheel settle within `TOUCH_BOTTOM_PX`).
 */
export function isTouchingChatBottom(distancePx: number, wasAtBottom: boolean): boolean {
  if (!Number.isFinite(distancePx) || distancePx <= TOUCH_BOTTOM_PX) return true;
  return wasAtBottom && distancePx <= NEAR_BOTTOM_PX;
}

export interface SelectionBoxRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width?: number;
  height?: number;
}

export interface SelectionBarPlacement {
  left: number;
  top: number;
  placement: "top" | "bottom";
}

function rectsOverlap(
  a: { left: number; top: number; right: number; bottom: number },
  b: { left: number; top: number; right: number; bottom: number },
  margin = 4,
): boolean {
  return !(
    a.right + margin <= b.left ||
    a.left >= b.right + margin ||
    a.bottom + margin <= b.top ||
    a.top >= b.bottom + margin
  );
}

/**
 * Pure geometric placement for `SelectionQuoteBar`:
 * prefers above the selection, flips below if colliding with viewport top OR any message action bar
 * (`.spt-actions`), and shifts horizontally clear of the action bar if both top and bottom overlap.
 */
export function computeSelectionBarPosition(
  selectionRect: { left: number; top: number; right: number; bottom: number; width: number },
  barSize: { width: number; height: number },
  viewport: { width: number; height: number },
  obstacleRects: readonly SelectionBoxRect[] = [],
  pad = 8,
  gap = 8,
): SelectionBarPlacement {
  const { width: w, height: h } = barSize;
  const { width: viewW, height: viewH } = viewport;
  const centerX = selectionRect.left + selectionRect.width / 2;
  const defaultLeft = Math.min(Math.max(pad, Math.round(centerX - w / 2)), Math.max(pad, viewW - w - pad));

  const topCandidate = Math.max(pad, Math.round(selectionRect.top - h - gap));
  const bottomCandidate = Math.min(viewH - h - pad, Math.round(selectionRect.bottom + gap));
  const fitsAbove = selectionRect.top - h - gap >= pad;
  const fitsBelow = selectionRect.bottom + h + gap <= viewH - pad;

  const boxAt = (left: number, top: number) => ({ left, top, right: left + w, bottom: top + h });
  const hitsObstacle = (left: number, top: number) => {
    const box = boxAt(left, top);
    return obstacleRects.some((obs) => rectsOverlap(box, obs));
  };

  if (fitsAbove && !hitsObstacle(defaultLeft, topCandidate)) {
    return { left: defaultLeft, top: topCandidate, placement: "top" };
  }
  if (fitsBelow && !hitsObstacle(defaultLeft, bottomCandidate)) {
    return { left: defaultLeft, top: bottomCandidate, placement: "bottom" };
  }

  for (const obs of obstacleRects) {
    const shiftedLeft = Math.max(pad, Math.round(obs.left - w - gap));
    if (fitsAbove && !hitsObstacle(shiftedLeft, topCandidate)) {
      return { left: shiftedLeft, top: topCandidate, placement: "top" };
    }
    if (fitsBelow && !hitsObstacle(shiftedLeft, bottomCandidate)) {
      return { left: shiftedLeft, top: bottomCandidate, placement: "bottom" };
    }
  }

  const openBelow = !fitsAbove && fitsBelow;
  return {
    left: defaultLeft,
    top: openBelow ? bottomCandidate : topCandidate,
    placement: openBelow ? "bottom" : "top",
  };
}
