import { t } from "./i18n.js";
import { LEGACY_PATROL_JSON_RE } from "./system-notice-pref.js";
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

const LEGACY_TEAM_PLAN_RE = /^项目组「([^」]+)」.*提交了\s*\d+\s*人组队方案/;

function resolveActionResultStatus(
  msg: Pick<SecretaryMessage, "actionResult" | "text">,
): "approved" | "rejected" | "failed" {
  const explicit = msg.actionResult?.status;
  if (explicit === "approved" || explicit === "rejected" || explicit === "failed") {
    return explicit;
  }
  const text = msg.text ?? "";
  if (/已拒绝|被拒绝/.test(text)) return "rejected";
  if (/失败|未完成|未能执行/.test(text)) return "failed";
  return "approved";
}

/**
 * Maps any secretary system message onto one of the 4 restrained semantic visual tiers
 * (pure CSS token modifiers; zero hardcoded hex):
 * 1. Action receipts: approved (pine green) / rejected (neutral dashed) / failed (vermilion)
 * 2. Collaboration & pending decisions: escalation / team-plan / group-reply (warm gold)
 * 3. Alerts & errors: quota-alert low (warm orange) / quota exhausted & delivery failed (vermilion)
 * 4. Background quiet & runtime handoff: patrol (light neutral gray) / recovery (cool cyan/teal)
 */
export function resolveSecretarySystemPresentation(
  msg: Pick<SecretaryMessage, "role" | "kind" | "text" | "actionResult" | "quotaAlert" | "groupReply">,
): SecretarySystemPresentation {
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

  if (
    msg.kind === "escalation" ||
    msg.kind === "team-plan" ||
    msg.kind === "group-reply" ||
    (!msg.kind && LEGACY_TEAM_PLAN_RE.test((msg.text ?? "").trim()))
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

  if (msg.kind === "channel-delivery-failed") {
    return {
      tone: "alert-error",
      className: "wsp-system-msg wsp-sys-alert-error wsp-delivery-failed-msg",
    };
  }

  if (
    msg.kind === "patrol" ||
    (!msg.kind && LEGACY_PATROL_JSON_RE.test((msg.text ?? "").trim()))
  ) {
    return {
      tone: "patrol",
      className: "wsp-system-msg wsp-sys-patrol",
    };
  }

  if (msg.kind === "recovery") {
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
