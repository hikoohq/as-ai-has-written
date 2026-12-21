import type { HarnessMessage } from "@hikoo-core/ai-law-contracts";
import { formatTargetDisplayLabel, type SessionLiveTurn } from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import type { MemberQueuedMessage } from "./live-context.js";
import { formatDocTime } from "./types.js";
import { resolveDirectFailurePresentation, type DirectFailureOutcome } from "./written-errors.js";

export interface MemberContextRecordOptionInput {
  id: string;
  createdAt?: string;
  isCurrent?: boolean;
}

export interface MemberContextOptimisticItem {
  localId: string;
  messageId?: string;
  text: string;
  createdAt: string;
  failedReason?: string;
  failedOutcome?: DirectFailureOutcome;
}

export interface MemberContextDirectFailure {
  messageId: string;
  error: string;
  ts: string;
  outcome?: DirectFailureOutcome;
}

export function formatMemberSourceBadge(input: {
  isViewingPredecessor: boolean;
  origin: string;
  activeViewMode: string;
}): string {
  if (input.isViewingPredecessor) {
    return t("written.memberCtx.sourcePredecessor", "历史前任 · 离线转述");
  }
  if (input.origin === "desktop") {
    return t("written.memberCtx.sourceDesktop", "原生桌面端 · 历史转述");
  }
  if (input.activeViewMode === "history") {
    return t("written.memberCtx.sourceInAppHistory", "应用内会话 · 历史转述");
  }
  return t("written.memberCtx.sourceInAppLive", "应用内会话 · 实时流");
}

/**
 * Formats member context subtitle parts while deduplicating identity name vs engine label
 * so identical names never render as "Codex · Codex".
 */
export function resolveMemberContextSubtitle(input: {
  identityName?: string | null;
  targetId?: string | null;
}): { primaryLabel: string; engineLabel: string | null } {
  const primaryLabel = input.identityName?.trim() || t("written.memberCtx.memberRole", "席位成员");
  const targetId = input.targetId?.trim();
  if (!targetId) return { primaryLabel, engineLabel: null };
  const resolvedEngine = formatTargetDisplayLabel(
    targetId,
    undefined,
    t("written.identity.unnamedEngine", "未知引擎"),
  ).trim();
  if (!resolvedEngine) return { primaryLabel, engineLabel: null };
  const normPrimary = primaryLabel.toLowerCase();
  const normEngine = resolvedEngine.toLowerCase();
  if (normPrimary === normEngine || normPrimary.includes(normEngine)) {
    return { primaryLabel, engineLabel: null };
  }
  return { primaryLabel, engineLabel: resolvedEngine };
}

export function buildMemberRecordOptions(
  records: readonly MemberContextRecordOptionInput[],
): Array<{ value: string; label: string }> {
  let predecessorIndex = 0;
  return records.map((rec) => {
    const stamp = rec.createdAt ? formatDocTime(rec.createdAt) : "";
    if (rec.isCurrent) {
      return { value: "", label: `${t("written.memberCtx.currentSession", "当前会话")}${stamp ? ` · ${stamp}` : ""}` };
    }
    predecessorIndex += 1;
    return {
      value: rec.id,
      label: `${t("written.memberCtx.predecessorLabel", "前任 #{index}", { index: predecessorIndex })}${stamp ? ` · ${stamp}` : ""} (${rec.id.slice(0, 8)})`,
    };
  });
}

export function formatLatestDirectFailureText(
  failure: MemberContextDirectFailure | undefined,
  failedText: string | undefined,
): string | null {
  if (!failure) return null;
  const presentation = resolveDirectFailurePresentation(failure.outcome);
  const prefix = failedText
    ? `「${failedText.length > 36 ? `${failedText.slice(0, 36)}…` : failedText}」${presentation.summaryPrefix}：`
    : `消息 #${failure.messageId.slice(0, 8)} ${presentation.summaryPrefix}：`;
  const extraGuidance =
    presentation.guidance && !failure.error.includes("查看") ? ` ${presentation.guidance}` : "";
  return `${prefix}${failure.error}${extraGuidance}`;
}

export function buildMergedMemberMessages(input: {
  messages: readonly HarnessMessage[];
  optimisticMessages: readonly MemberContextOptimisticItem[];
  queuedMessages: readonly MemberQueuedMessage[];
  liveTurn: SessionLiveTurn | null;
  isViewingPredecessor: boolean;
  activeViewMode: string;
}): HarnessMessage[] {
  const { messages, optimisticMessages, queuedMessages, liveTurn, isViewingPredecessor, activeViewMode } = input;
  const base =
    liveTurn && !isViewingPredecessor && activeViewMode === "live"
      ? messages.filter((m) => !(m.role === "assistant" && m.id === liveTurn.messageId))
      : [...messages];
  const seenUserIds = new Set(base.filter((m) => m.role === "user").map((m) => m.id));
  const optBubbles: HarnessMessage[] = optimisticMessages.map((opt) => {
    const pres = opt.failedReason ? resolveDirectFailurePresentation(opt.failedOutcome) : null;
    if (opt.messageId) seenUserIds.add(opt.messageId);
    return {
      id: opt.messageId ?? opt.localId,
      role: "user",
      createdAt: opt.createdAt,
      parts:
        opt.failedReason && pres
          ? [
              { type: "text", text: opt.text },
              {
                type: "notice",
                level: pres.bubbleLevel,
                code: "DIRECT_SEND_FAILED",
                text: `${pres.bubblePrefix}：${opt.failedReason}`,
              },
            ]
          : [{ type: "text", text: opt.text }],
    };
  });
  const liveCreatedMs =
    liveTurn && !isViewingPredecessor && activeViewMode === "live" && liveTurn.createdAt
      ? Date.parse(liveTurn.createdAt)
      : Number.NaN;
  const queuedBubbles: HarnessMessage[] =
    !isViewingPredecessor && activeViewMode === "live"
      ? queuedMessages
          .filter((q) => !seenUserIds.has(q.messageId))
          .map((q, idx) => {
            const parsedMs = Date.parse(q.createdAt);
            const safeMs = Number.isFinite(liveCreatedMs)
              ? Math.max(Number.isFinite(parsedMs) ? parsedMs : liveCreatedMs, liveCreatedMs + 1 + idx)
              : Number.isFinite(parsedMs)
                ? parsedMs
                : Date.now() + idx;
            return {
              id: q.messageId,
              role: "user",
              createdAt: new Date(safeMs).toISOString(),
              parts: [{ type: "text", text: q.text }],
            };
          })
      : [];
  if (!optBubbles.length && !queuedBubbles.length) return base;
  return [...base, ...queuedBubbles, ...optBubbles];
}
