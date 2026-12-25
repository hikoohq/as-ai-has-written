import { t } from "./i18n.js";
import {
  isInterruptedSecretaryTurnNotice,
  LEGACY_PATROL_JSON_RE,
  LEGACY_RECOVERY_RE,
  LEGACY_TEAM_PLAN_RE,
  resolveActionResultStatus,
} from "./system-notice-tiers.js";
import type { SecretaryMessage } from "./types.js";

export type SecretarySystemTone =
  | "action-approved"
  | "action-rejected"
  | "action-failed"
  | "collab"
  | "alert-low"
  | "alert-error"
  | "patrol"
  | "runtime"
  | "neutral";

export type SecretaryAudienceBadgeTone =
  | "to-secretary"
  | "user-action"
  | "quota-low"
  | "quota-exhausted"
  | "delivery-failed"
  | "action-approved"
  | "action-rejected"
  | "action-failed"
  | "collab"
  | "runtime";

export interface SecretarySystemPresentation {
  tone: SecretarySystemTone;
  className: string;
  badge?: {
    label: string;
    tone: SecretaryAudienceBadgeTone;
  };
}

/**
 * Maps any secretary system message onto the 4-tier semantic visual presentation
 * (pure CSS token modifiers; zero hardcoded hex):
 * 1. Tier 1 process trace: action-approved / patrol / scheduled-task
 * 2. Tier 2 collab & handoff: team-plan / group-reply (warm gold) & recovery (cool cyan)
 * 3. Tier 3 alerts & errors: escalation & quota-alert low (warm orange) / action-failed, turn-failed, quota exhausted & delivery failed (vermilion)
 * 4. Tier 4 rejected/cancelled: action-rejected (neutral dashed)
 */
export function resolveSecretarySystemPresentation(
  msg: Pick<SecretaryMessage, "role" | "kind" | "text" | "actionResult" | "quotaAlert" | "groupReply">,
): SecretarySystemPresentation {
  const trimmed = (msg.text ?? "").trim();

  if (msg.kind === "action-result") {
    const status = resolveActionResultStatus(msg);
    if (status === "failed") {
      return {
        tone: "action-failed",
        className: "wsp-system-msg wsp-sys-action-failed",
        badge: {
          label: t("written.sec.chat.actionStatusFailed", "执行失败"),
          tone: "action-failed",
        },
      };
    }
    if (status === "rejected") {
      return {
        tone: "action-rejected",
        className: "wsp-system-msg wsp-sys-action-rejected",
        badge: {
          label: t("written.sec.chat.actionStatusRejected", "已拒绝"),
          tone: "action-rejected",
        },
      };
    }
    return {
      tone: "action-approved",
      className: "wsp-system-msg wsp-sys-action-approved",
      badge: {
        label: t("written.sec.chat.actionStatusApproved", "已批准执行"),
        tone: "action-approved",
      },
    };
  }

  if (msg.kind === "escalation") {
    return {
      tone: "alert-low",
      className: "wsp-system-msg wsp-sys-alert-low",
      badge: {
        label: t("written.sn.badge.escalation", "超时升级"),
        tone: "quota-low",
      },
    };
  }

  if (
    msg.kind === "team-plan" ||
    msg.kind === "group-reply" ||
    msg.kind === "boundary-approval" ||
    (!msg.kind && LEGACY_TEAM_PLAN_RE.test(trimmed))
  ) {
    return {
      tone: "collab",
      className: "wsp-system-msg wsp-sys-collab",
    };
  }

  if (msg.kind === "quota-alert") {
    const exhausted = msg.quotaAlert?.level === "exhausted";
    return exhausted
      ? { tone: "alert-error", className: "wsp-system-msg wsp-sys-alert-error" }
      : { tone: "alert-low", className: "wsp-system-msg wsp-sys-alert-low" };
  }

  if (isInterruptedSecretaryTurnNotice(msg)) {
    return {
      tone: "action-rejected",
      className: "wsp-system-msg wsp-sys-action-rejected",
      badge: {
        label: t("written.sn.badge.turnInterrupted", "已中断"),
        tone: "action-rejected",
      },
    };
  }

  if (msg.kind === "turn-failed") {
    return {
      tone: "alert-error",
      className: "wsp-system-msg wsp-sys-alert-error",
      badge: {
        label: t("written.sn.badge.turnFailed", "回合失败"),
        tone: "action-failed",
      },
    };
  }

  if (msg.kind === "channel-delivery-failed") {
    return {
      tone: "alert-error",
      className: "wsp-system-msg wsp-sys-alert-error wsp-delivery-failed-msg",
    };
  }

  if (
    msg.kind === "patrol" ||
    msg.kind === "scheduled-task" ||
    (!msg.kind && LEGACY_PATROL_JSON_RE.test(trimmed))
  ) {
    return {
      tone: "patrol",
      className: "wsp-system-msg wsp-sys-patrol",
    };
  }

  if (msg.kind === "recovery" || (!msg.kind && LEGACY_RECOVERY_RE.test(trimmed))) {
    return {
      tone: "runtime",
      className: "wsp-system-msg wsp-sys-runtime",
      badge: {
        label: t("written.sec.chat.recoveryTag", "运行时交接"),
        tone: "runtime",
      },
    };
  }

  return {
    tone: "neutral",
    className: "wsp-system-msg wsp-sys-neutral",
  };
}

/**
 * Wraps bare https:// / http:// URLs in angle brackets so MarkdownContent autolinks
 * them cleanly without double-wrapping existing Markdown links or autolinks.
 */
export function linkifyActionResultText(text: string): string {
  return text.replace(/https?:\/\/[^\s<>()（）「」]+/g, (rawUrl, offset: number, source: string) => {
    const prev = offset > 0 ? source[offset - 1] : "";
    const prev2 = offset > 1 ? source.slice(offset - 2, offset) : "";
    if (prev === "<" || prev2 === "](") return rawUrl;
    const trimmed = rawUrl.replace(/[.,;:!?。，；：！？）】》]+$/, "");
    const suffix = rawUrl.slice(trimmed.length);
    return trimmed ? `<${trimmed}>${suffix}` : rawUrl;
  });
}
