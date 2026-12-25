import { t } from "./i18n.js";
import {
  hasIdentityNamePlaceholder,
  memberDisplayName,
  type CreateGroupResponse,
  type GroupEvent,
  type GroupMember,
  type IdentityOption,
} from "./types.js";

export const TOUCH_BOTTOM_PX = 24;
export const NEAR_BOTTOM_PX = 80;

export interface CreateGroupFeedback {
  tone: "ok" | "warn";
  title: string;
  text: string;
  hasPartialIssue: boolean;
}

export function resolveCreatedGroupWorkspaceLabel(
  workspaceId: string,
  workspaces?: ReadonlyArray<{ id: string; name?: string }>,
): string {
  const matched = workspaces?.find((w) => w.id === workspaceId)?.name?.trim();
  return matched || workspaceId;
}

export function resolveArchiveStopTargetName(
  key: string,
  catalog: {
    groups: ReadonlyArray<{ workspaceId: string; name?: string }>;
    relayThreads?: ReadonlyArray<{ workspaceId: string; id: string; title?: string }>;
    workspaces?: ReadonlyArray<{ id: string; name?: string }>;
  },
): string {
  if (key.startsWith("group:")) {
    const wsId = key.slice("group:".length);
    return (
      catalog.groups.find((g) => g.workspaceId === wsId)?.name?.trim() ||
      catalog.workspaces?.find((w) => w.id === wsId)?.name?.trim() ||
      wsId ||
      key
    );
  }
  if (key.startsWith("relay:")) {
    const rest = key.slice("relay:".length);
    const sep = rest.indexOf(":");
    if (sep > 0) {
      const workspaceId = rest.slice(0, sep);
      const threadId = rest.slice(sep + 1);
      const thread = catalog.relayThreads?.find((t) => t.workspaceId === workspaceId && t.id === threadId);
      const threadTitle = thread?.title?.trim();
      if (threadTitle) return threadTitle;
      const wsName = catalog.workspaces?.find((w) => w.id === workspaceId)?.name?.trim();
      if (wsName) return wsName;
      if (threadId) return threadId;
    }
  }
  return key;
}

/**
 * Formats user-facing feedback for `groups.create`, surfacing partial-success failures
 * (`initialTaskError`, `failedStarts`, `startDeferred`) so users always know the group was
 * created and which follow-up step needs retry inside the group.
 */
export function formatCreateGroupFeedback(
  result: CreateGroupResponse,
  memberNames?: ReadonlyMap<string, string>,
  workspaceLabel?: string,
): CreateGroupFeedback {
  const wsDisplay = workspaceLabel?.trim() || result.workspaceId;
  const taskErr = result.initialTaskError?.trim();
  const failedStarts = result.failedStarts ?? [];
  const failedText = failedStarts
    .map((f) => `${memberNames?.get(f.memberId) ?? f.memberId}（${f.error}）`)
    .join("、");
  if (taskErr || failedStarts.length > 0) {
    const issues: string[] = [];
    if (taskErr) issues.push(`初始任务未交办：${taskErr}`);
    if (failedStarts.length > 0) issues.push(`${failedStarts.length} 名成员未启动：${failedText}`);
    return {
      tone: "warn",
      title: "项目组已创建（部分步骤未完成）",
      text: `已创建至工作区 ${wsDisplay}，但${issues.join("；")}。可进入项目组重试。`,
      hasPartialIssue: true,
    };
  }
  if (result.startDeferred) {
    return {
      tone: "ok",
      title: "项目组已创建",
      text: `已创建至工作区 ${wsDisplay}（当前为非活动状态，已延后自动启动成员）。`,
      hasPartialIssue: false,
    };
  }
  return {
    tone: "ok",
    title: t("written.groups.createdToastTitle", "项目组已创建"),
    text: t("written.groups.createdToastText", "已创建至工作区 {id}，现可进入群聊或继续调整配置", {
      id: wsDisplay,
    }),
    hasPartialIssue: false,
  };
}

/**
 * Pure seq-based upsert + sort helper for group chat events so optimistic/send-returned rows
 * never drop intermediate server events or create duplicates when incremental polling catches up.
 */
export function mergeChatEventsBySeq<T extends Pick<GroupEvent, "seq">>(
  existing: readonly T[],
  incoming: readonly T[],
): { events: T[]; addedCount: number; changed: boolean } {
  if (incoming.length === 0) {
    return { events: existing as T[], addedCount: 0, changed: false };
  }
  const bySeq = new Map<number, T>();
  for (const row of existing) bySeq.set(row.seq, row);
  let addedCount = 0;
  let changed = false;
  for (const row of incoming) {
    const prev = bySeq.get(row.seq);
    if (!prev) {
      bySeq.set(row.seq, row);
      addedCount += 1;
      changed = true;
    } else if (JSON.stringify(prev) !== JSON.stringify(row)) {
      bySeq.set(row.seq, row);
      changed = true;
    }
  }
  if (!changed) {
    return { events: existing as T[], addedCount: 0, changed: false };
  }
  const events = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  return { events, addedCount, changed: true };
}

/**
 * Group chat direct single-member steer is ONLY safe when the complete target set is strictly
 * one busy steer-capable member with no replyTo, parts, quotes, or attachments.
 */
export function canDirectSteerGroupTarget(input: {
  effectiveTargetIds: readonly string[];
  busyTargetIds: readonly string[];
  hasReplyTarget: boolean;
  hasParts: boolean;
  hasQuotes: boolean;
  hasAttachments: boolean;
  targetSupportsSteer: boolean;
}): boolean {
  return (
    input.effectiveTargetIds.length === 1 &&
    input.busyTargetIds.length === 1 &&
    input.effectiveTargetIds[0] === input.busyTargetIds[0] &&
    !input.hasReplyTarget &&
    !input.hasParts &&
    !input.hasQuotes &&
    !input.hasAttachments &&
    input.targetSupportsSteer
  );
}

/**
 * Resolves a truthful status feedback category from a group `chat.steer` delivery receipt.
 */
export function classifyGroupSteerReceipt(delivery?: {
  status?: string;
  reason?: string;
}): "steered" | "submitting" | "unverified" | "queued" | "none" {
  if (!delivery) return "none";
  if (delivery.status === "delivered") return "steered";
  if (delivery.reason === "STEER_SENDING") return "submitting";
  if (delivery.status === "unverified") return "unverified";
  if (delivery.status === "queued") return "queued";
  return "none";
}

/**
 * Resolves a member label for the @ picker via the unified `memberDisplayName` helper,
 * resolving `{identity}` templates cleanly to the bound identity's display name (never truncating).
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
